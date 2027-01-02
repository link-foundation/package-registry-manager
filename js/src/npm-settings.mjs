import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultBrowserProfile } from "./profile.mjs";
import { trustNpmSpec } from "./prerequisites.mjs";
import { publisherIdentities } from "./repository-identity.mjs";

// A receipt is positive evidence only, never authorization to replace another
// publisher. A live answer supersedes it, including an empty trust list.
function context(item, options) {
  const registry =
    options.env?.PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY ??
    process.env.PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY ??
    "https://registry.npmjs.org";
  const url = new URL(registry);
  return {
    registry: url.origin + url.pathname.replace(/\/$/, ""),
    account: item.registry_account ?? null,
  };
}

function receipt(name, options) {
  const base =
    options.receiptDirectory ??
    path.join(path.dirname(defaultBrowserProfile()), "npm-trust");
  return path.join(base, `${encodeURIComponent(name)}.json`);
}

export async function rememberPublisher(item, options) {
  const file = receipt(item.name, options);
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const {
      repository,
      workflow,
      environment,
      permissions,
      status,
      validated,
      expired,
      validatedAt,
      expiresAt,
      id,
    } = item.configured_publishers[0];
    await writeFile(
      file,
      JSON.stringify({
        created: Date.now(),
        ...context(item, options),
        publisher: {
          repository,
          workflow,
          environment,
          permissions,
          status,
          validated,
          expired,
          validatedAt,
          expiresAt,
          id,
        },
      }),
      { mode: 0o600 },
    );
  } catch (error) {
    if (options.verbose) {
      console.error("Could not save npm publisher receipt:", error.message);
    }
  }
}

export function parseNpmSettings(output) {
  if (typeof output !== "string") {
    return;
  }
  const parsed = publisherIdentities(output);
  if (
    parsed.length ||
    /^\s*\[\s*\]\s*$|no trusted publisher|no trust configurations found/i.test(
      output,
    )
  ) {
    return parsed;
  }
}

export async function npmSettings(item, repository, output, options) {
  const file = receipt(item.name, options);
  const entries = parseNpmSettings(output);
  if (entries) {
    await rm(file, { force: true }).catch(() => {});
    return entries;
  }
  if (!options.liveSettings && !options.verifyPublishers) {
    try {
      const { created, publisher, registry, account } = JSON.parse(
        await readFile(file, "utf8"),
      );
      const age = Date.now() - created;
      if (
        publisher.workflow === item.workflow &&
        registry === context(item, options).registry &&
        account === context(item, options).account &&
        (age < 0 || age >= 7200000)
      ) {
        item.publisher_settings_reason =
          "stale npm receipt. Refresh publisher settings with --verify-publishers";
      }
      if (
        registry === context(item, options).registry &&
        account === context(item, options).account &&
        age >= 0 &&
        age < 7200000 &&
        publisher.repository.toLowerCase() ===
          `${repository.github_owner}/${repository.github_repository}`.toLowerCase() &&
        publisher.workflow === (options.workflow ?? item.workflow) &&
        (publisher.environment ?? null) ===
          (options.publisherEnvironment ?? item.environment ?? null)
      ) {
        item.publisher_receipt = { created, age_ms: age, registry, account };
        item.publisher_settings_reason = "recently confirmed npm publisher";
        return [publisher];
      }
    } catch {
      // No readable receipt. Unknown settings are not an empty list.
    }
  }
  const approved = await options.readNpmPublishers?.(item, repository);
  if (Array.isArray(approved) && approved.length !== 1) {
    await rm(file, { force: true }).catch(() => {});
  }
  if (approved?.length === 1) {
    await rememberPublisher(
      { ...item, configured_publishers: approved },
      options,
    );
  }
  return approved;
}

// Reuse setup's TTY shim, browser watcher and fresh-link retries. npm with
// --json buffers the approval link until exit, so parse human output.
export async function approveNpmList(item, session, auth) {
  const run = (program, args, id) =>
    session.runProcess(
      { id, cwd: ".", command: { program, args } },
      false,
      auth.env,
    );
  const list = () =>
    run(
      "npx",
      [
        "-y",
        trustNpmSpec(process.versions.node),
        "trust",
        "list",
        item.name,
        "--browser=false",
      ],
      "check-trust",
    );
  let result =
    auth.expired && !auth.attempted
      ? { code: 1, stderr: "E401" }
      : await list();
  if (
    result.code !== 0 &&
    /\bE401\b|\bENEEDAUTH\b/.test(`${result.stderr} ${result.stdout}`) &&
    !auth.attempted
  ) {
    auth.attempted = true;
    await isolatedLogin(auth);
    session.options.repository = auth.directory;
    if (existsSync(auth.env.NPM_CONFIG_USERCONFIG)) {
      result = await list();
    }
    if (result.code === 0) {
      return parseNpmSettings(result.stdout);
    }
    const login = await run(
      "npm",
      ["login", "--auth-type=web", "--browser=false"],
      "sign-in",
    );
    if (login.code === 0) {
      result = await list();
    }
  }
  return result.code === 0 ? parseNpmSettings(result.stdout) : undefined;
}

// Only npm can establish the current account's effective team access.
export async function requireNpmWrite(session) {
  const item = session.plan.package;
  if (
    session.plan.registry !== "npm" ||
    session.conditions.has("package-missing")
  ) {
    return;
  }
  const npm = (args) =>
    session.capture({ id: "check-sign-in", command: { program: "npm", args } });
  const result = await npm(["whoami", "--browser=false"]);
  const user = result.stdout?.trim();
  if (result.code !== 0 || !user) {
    throw new Error(
      "npm identity unknown. Sign in before changing publisher settings.",
    );
  }
  item.registry_account = user;
  const access = await npm([
    "access",
    "list",
    "collaborators",
    item.name,
    "--json",
  ]);
  let grants;
  try {
    if (access.code === 0) {
      grants = JSON.parse(access.stdout);
    }
  } catch {
    /* fail closed */
  }
  if (grants && typeof grants === "object" && !Array.isArray(grants)) {
    if (["write", "read-write"].includes(grants[user])) {
      return;
    }
    throw new Error(
      `npm account ${user} lacks write access to ${item.name}. Check team membership.`,
    );
  }
  if (session.owners?.some((name) => name === user)) {
    return;
  }
  throw new Error(
    "npm write access unknown. Check npm access list collaborators before continuing.",
  );
}

export async function isolatedLogin(auth) {
  auth.directory = path.join(
    auth.stateDirectory ?? path.dirname(defaultBrowserProfile()),
    "npm-session",
  );
  await mkdir(auth.directory, { recursive: true, mode: 0o700 });
  auth.env = {
    NPM_CONFIG_USERCONFIG: path.join(auth.directory, "npmrc"),
    NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
  };
}
