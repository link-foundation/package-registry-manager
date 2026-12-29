import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { mkdir, writeFile, readFile, lstat, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// Service, identity authority, login, registration, preferred publication mechanism.
export const providers = {
  npm: [
    "npm",
    "direct",
    "https://www.npmjs.com/login",
    "https://www.npmjs.com/signup",
    "oidc",
  ],
  "crates-io": ["crates.io", "github", "https://crates.io/login", null, "oidc"],
  pypi: [
    "PyPI",
    "direct",
    "https://pypi.org/account/login/",
    "https://pypi.org/account/register/",
    "oidc",
  ],
  "go-modules": ["Go module proxy", "tag", null, null, "git tag"],
  nuget: [
    "NuGet Gallery",
    "microsoft",
    "https://www.nuget.org/users/account/LogOn",
    null,
    "oidc",
  ],
  "maven-central": [
    "Central Portal",
    "direct",
    "https://central.sonatype.com/publishing",
    "https://central.sonatype.com/register/central-portal",
    "signed bundle",
  ],
  packagist: [
    "Packagist",
    "direct",
    "https://packagist.org/login/",
    "https://packagist.org/register/",
    "GitHub hook",
  ],
  "docker-hub": [
    "Docker Hub",
    "direct",
    "https://hub.docker.com/login",
    "https://app.docker.com/signup",
    "scoped token",
  ],
  ghcr: [
    "GitHub Packages",
    "github",
    "https://github.com/login",
    "https://github.com/signup",
    "GITHUB_TOKEN",
  ],
  rubygems: [
    "RubyGems",
    "direct",
    "https://rubygems.org/sign_in",
    "https://rubygems.org/sign_up",
    "oidc",
  ],
  jsr: ["JSR", "github", "https://jsr.io/login", null, "oidc"],
  "vscode-marketplace": [
    "Visual Studio Marketplace",
    "microsoft",
    "https://marketplace.visualstudio.com/manage",
    null,
    "publisher PAT",
  ],
  "open-vsx": [
    "Open VSX",
    "github",
    "https://open-vsx.org/user-settings/tokens",
    null,
    "publisher token",
  ],
  "chrome-web-store": [
    "Chrome Web Store",
    "google",
    "https://chrome.google.com/webstore/devconsole",
    null,
    "OAuth",
  ],
  cmake: ["CMake / GitHub Releases", "tag", null, null, "release assets"],
  conan: ["Conan remote", "remote", null, null, "remote credentials"],
  vcpkg: [
    "vcpkg registry repository",
    "tag",
    null,
    null,
    "registry pull request",
  ],
  swiftpm: ["Swift Package Manager", "tag", null, null, "git tag"],
};
export const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const stateRoot = () =>
  path.resolve(
    process.env.PRM_STATE_DIR ||
      path.join(homedir(), ".local/state/package-registry-manager"),
  );
export async function checkpoint(binding) {
  const directory = path.join(stateRoot(), "onboarding");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" &&
      (stat.uid !== process.getuid() || stat.mode & 0o077))
  ) {
    throw new Error("Unsafe checkpoint directory");
  }
  const file = path.join(directory, digest(binding));
  return {
    async pending() {
      return lstat(file).then(
        () => true,
        (e) => {
          if (e.code === "ENOENT") {
            return false;
          }
          throw e;
        },
      );
    },
    begin: () => writeFile(file, "pending\n", { flag: "wx", mode: 0o600 }),
    finish: () => rm(file, { force: true }),
  };
}

export function capabilities(registry, items = [], account) {
  const [provider, identity, , , mechanism] = providers[registry];
  const tag = identity === "tag";
  const rows = items.filter((p) => p.registry === registry);
  const enabled = rows.filter((p) => p.publishable !== false);
  const owns = (p) =>
    p.owner_verified ??
    (p.registry_account && p.registry_owners?.length
      ? p.registry_owners.includes(p.registry_account)
      : undefined);
  const all = (predicate) => enabled.length > 0 && enabled.every(predicate);
  const result = (via, status = "unknown") => ({ via, status });
  const auth = identity === "direct" ? provider : identity;
  const absent = tag ? "not-applicable" : undefined;
  const session =
    account?.status === "verified"
      ? "verified"
      : account?.status === "blocked"
        ? "blocked"
        : "unknown";
  const trusted = mechanism === "oidc";
  const settings = all((p) => p.publisher_settings_verified === true);
  const workflow = all((p) => p.workflow);
  const actions = [];
  const mismatch = enabled.some((p) => p.ci_verified === false);
  if (mismatch) {
    actions.push(trusted ? "match-workflow-to-publisher" : "repair-workflow");
  }
  if (enabled.length && !workflow) {
    actions.push("configure-workflow");
  }
  if (trusted && !settings) {
    actions.push("verify-registry-publisher");
  }
  if (
    trusted &&
    rows.some((p) => p.publisher_settings_verified === false && p.workflow)
  ) {
    actions.push("match-publisher-to-workflow");
  }
  if (
    trusted &&
    rows.some((p) => p.configured_publishers?.length && !p.workflow)
  ) {
    if (!mismatch) {
      actions.push("match-workflow-to-publisher");
    }
  }
  return {
    registry,
    provider,
    identity,
    mechanism,
    actions,
    steps: {
      discovery: result(provider, rows.length ? "verified" : "unknown"),
      registration: result(
        auth,
        absent ?? (account?.registered ? "verified" : "unknown"),
      ),
      verification: result(
        auth,
        absent ?? (account?.confirmed ? "verified" : "unknown"),
      ),
      login: result(
        auth,
        absent ??
          (all((p) => p.registry_account) && !account ? "verified" : session),
      ),
      namespace: result(
        tag ? "GitHub" : provider,
        all((p) => owns(p) === true)
          ? "verified"
          : enabled.some((p) => owns(p) === false)
            ? "blocked"
            : "unknown",
      ),
      permissions: result(
        provider,
        all((p) => p.publish_permission === true)
          ? "verified"
          : rows.some((p) => p.publish_permission === false)
            ? "blocked"
            : "unknown",
      ),
      trusted_publishing: result(
        mechanism,
        tag
          ? "not-applicable"
          : !trusted
            ? "unsupported"
            : settings
              ? "verified"
              : rows.some((p) => p.publisher_settings_verified === false)
                ? "blocked"
                : "unknown",
      ),
      ci: result(
        "GitHub Actions",
        all((p) => p.ci_verified === true)
          ? "verified"
          : mismatch || (!workflow && enabled.length)
            ? "blocked"
            : "unknown",
      ),
      release: result(
        mechanism,
        all((p) => p.release_evidence?.job_state === "succeeded")
          ? "verified"
          : "unknown",
      ),
      publication: result(
        provider,
        all(
          (p) =>
            p.state === "published" ||
            p.expected_version_exists === true ||
            (p.expected_version_exists === undefined &&
              p.manifest_version_exists === true),
        )
          ? "verified"
          : "unknown",
      ),
      recovery: result(
        "GitHub Actions",
        rows.some((p) => p.state === "published")
          ? "not-applicable"
          : rows.some((p) => p.release_evidence?.job_state === "failed")
            ? "blocked"
            : "unknown",
      ),
    },
  };
}

export async function identitiesFor(registry) {
  if (!process.env.PRM_IDENTITY_FILE) {
    return [];
  }
  const file = path.resolve(process.env.PRM_IDENTITY_FILE);
  const stat = await lstat(file);
  if (
    !stat.isFile() ||
    stat.size > 65536 ||
    (process.platform !== "win32" &&
      (stat.uid !== process.getuid() || stat.mode & 0o077))
  ) {
    throw new Error("Use a private user-owned identity file");
  }
  const record = JSON.parse(await readFile(file, "utf8"))[registry] ?? [];
  return [record]
    .flat()
    .map((data) =>
      Object.fromEntries(
        [
          "email",
          "username",
          "firstName",
          "lastName",
          "country",
          "signup",
          "login",
        ]
          .filter((k) => typeof data[k] === "string" && data[k].trim())
          .map((k) => [k, data[k]]),
      ),
    );
}

export function chooseAccount(candidates, choice) {
  const unique = [...new Set(candidates.filter(Boolean))];
  if (unique.length === 1 && !choice) {
    return { account: unique[0] };
  }
  const options = unique.map((name) => ({
    label: `${name[0]}***${name.at(-1)}`,
    reference: digest([unique, name]).slice(0, 16),
  }));
  const index = options.findIndex((item) => item.reference === choice);
  if (index >= 0) {
    return { account: unique[index] };
  }
  if (unique.length > 1 || (choice && unique.length)) {
    return {
      status: "blocked",
      reason: "selection-required",
      choices: options,
      resume: "--account REFERENCE",
    };
  }
  return {};
}

// Never read a password field, hidden value, challenge URL or page snapshot.
export async function accountFlow(input, io) {
  const { registry, choice, register, noBrowser } = input;
  const [, authority, login, signup] = providers[registry];
  if (authority === "tag") {
    return { status: "not-applicable" };
  }
  const native = await io.session();
  const candidates = [
    ...new Set(
      [...(native.accounts ?? []), ...(io.identities ?? [])].filter(Boolean),
    ),
  ];
  // An identity provider may have a different set of accounts. Keep both
  // choices so a browser reference is never interpreted as a local one.
  const [localChoice, browserChoice] = choice?.split(".") ?? [];
  const selected = chooseAccount(candidates, localChoice);
  if (selected.status) {
    return selected;
  }
  if (localChoice && !selected.account) {
    return { status: "blocked", reason: "stale-account-selection" };
  }
  if (
    !browserChoice &&
    native.verified &&
    selected.account &&
    native.active === selected.account
  ) {
    return { status: "verified", via: "native" };
  }
  if (native.denied) {
    return { status: "blocked", reason: "access-denied" };
  }
  const identity = await io.identity(selected.account);
  const matches = (name) =>
    [selected.account, identity.username, identity.email].includes(name);
  const state = io.state ?? (await io.checkpoint(identity));
  const pending = await state.pending();
  const creating =
    register &&
    !browserChoice &&
    !pending &&
    !native.accounts?.includes(selected.account) &&
    !native.stale &&
    !native.verified;
  const registration = authority === "remote" ? identity.signup : signup;
  const endpoint =
    authority === "remote"
      ? (identity.login ?? (creating ? registration : null))
      : login;
  if (!endpoint) {
    return {
      status: "blocked",
      reason: "administrator-managed registration or native login required",
    };
  }
  if (noBrowser) {
    return {
      status: "blocked",
      reason: pending ? "activation-pending" : "login-required",
    };
  }
  const url = new URL(endpoint);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return { status: "blocked", reason: "unsafe-endpoint" };
  }
  const target = creating && registration ? new URL(registration) : null;
  if (
    target &&
    (target.protocol !== "https:" ||
      target.username ||
      target.password ||
      target.search ||
      target.hash)
  ) {
    return { status: "blocked", reason: "unsafe-endpoint" };
  }
  let browser;
  try {
    browser = await io.open(url.href);
    const attempted = new Set();
    let focused = false,
      filled = false,
      navigated = false,
      picked = false;
    for (let i = 0; i < (io.limit ?? 120); i++) {
      await io.unlock();
      const observation = await browser.inspect(url.origin);
      if (observation.choices?.length) {
        const pick = chooseAccount(observation.choices, browserChoice);
        if (pick.status) {
          const prefix = selected.account
            ? digest([candidates, selected.account]).slice(0, 16)
            : "";
          return {
            ...pick,
            choices: pick.choices.map(({ label, reference }) => ({
              label,
              reference: `${prefix}.${reference}`,
            })),
          };
        }
        if (!picked) {
          if (selected.account && !matches(pick.account)) {
            return { status: "blocked", reason: "account-mismatch" };
          }
          await browser.choose(pick.account);
          picked = true;
          selected.account ??= pick.account;
        }
      }
      if (observation.verified) {
        if (
          selected.account &&
          observation.active &&
          !matches(observation.active)
        ) {
          return { status: "blocked", reason: "account-mismatch" };
        }
        if (!picked && (browserChoice || (choice && !observation.active))) {
          return { status: "blocked", reason: "account-unverified" };
        }
        if (pending || filled) {
          await state.finish();
        }
        return {
          status: "verified",
          via: "browser",
          registered: (filled || pending) && observation.confirmed === true,
          confirmed: observation.confirmed === true,
        };
      }
      if (observation.denied) {
        return { status: "blocked", reason: "access-denied" };
      }
      if (
        !attempted.size &&
        target &&
        !navigated &&
        !observation.signup &&
        !observation.saved &&
        observation.method === "direct"
      ) {
        await browser.navigate(target.href);
        navigated = true;
        continue;
      }
      if (
        !attempted.size &&
        !filled &&
        observation.signup &&
        creating &&
        !observation.saved
      ) {
        if (!identity.email) {
          return { status: "blocked", reason: "approved-identity-required" };
        }
        await state.begin();
        filled = true;
        await browser.fill(identity);
      } else if (
        !observation.signup &&
        observation.method &&
        !attempted.has(observation.method)
      ) {
        // A delegated login can lead to a second passkey or password prompt.
        // Never click the same sign-in method repeatedly while waiting.
        attempted.add(observation.method);
        await browser.signIn(
          observation.method,
          selected.account ?? identity.username ?? identity.email,
        );
      }
      if (observation.challenge && !focused) {
        await browser.focus();
        focused = true;
      }
      await (io.pause ?? delay)(1000);
    }
    return {
      status: "blocked",
      reason: (await state.pending()) ? "activation-pending" : "login-pending",
    };
  } catch {
    return { status: "blocked", reason: "navigation-unavailable" };
  } finally {
    await browser?.close();
  }
}
