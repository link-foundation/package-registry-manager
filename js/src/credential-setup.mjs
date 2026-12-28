import { readFileSync } from "node:fs";
import { waitForCompletion } from "./browser-completion.mjs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { githubServices } from "./github.mjs";
import {
  cycleCredential,
  secretName,
  trackedTokenIds,
  recordTokenId,
  completeRotation,
} from "./ci-credential-cycle.mjs";
import { AUTH_FAILURE_PATTERNS } from "./publishing-policy.mjs";
import {
  TOKEN_PROVIDERS,
  tokenFormScript,
  READ_TOKEN,
  revokedScript,
} from "./credential-browser.mjs";
import {
  createDockerHubToken,
  dockerHubCredentialStatus,
  revokeDockerHubTokens,
} from "./docker-hub-token.mjs";

const providerOutcome = readFileSync(
  new URL("./provider-outcome.js", import.meta.url),
  "utf8",
)
  .trim()
  .replace(/;$/, "");
const atProvider = (url, script) =>
  `${providerOutcome}(${JSON.stringify(url)},()=>${script})`;
/** Provision only when GitHub CI reports a missing or broken credential. */
export async function setupCredential(session) {
  const { plan, options } = session;
  const provider = TOKEN_PROVIDERS[plan.registry];
  if (!provider) {
    throw new Error(`no token provider for ${plan.registry}`);
  }
  const automateToken =
    provider.automation === "docker-hub" &&
    options.yes &&
    options.tokenAutomation !== false;
  const contents = await readFile(
    path.join(options.repository, ".package-registry-manager.json"),
    "utf8",
  ).catch((error) => {
    if (error.code === "ENOENT") {
      return "{}";
    }
    throw error;
  });
  const settings = JSON.parse(contents).tokens?.[plan.registry] ?? {};
  const { github_owner: owner, github_repository: repository } =
    plan.repository;
  if (!owner || !repository) {
    throw new Error("token setup requires GitHub repository coordinates");
  }
  const slug = `${owner}/${repository}`;
  const secret = secretName(
    options.secretName ??
      settings.secret ??
      plan.package.token_secrets?.[0] ??
      provider.secret,
    plan.registry,
    slug,
  );
  if (settings.level && !["repo", "org"].includes(settings.level)) {
    throw new Error("token secret level must be repo or org");
  }
  const github = options.github ?? githubServices(options);
  const scope = { repo: slug };
  const visibility = settings.visibility ?? provider.visibility ?? "selected";
  if (!["all", "private", "selected"].includes(visibility)) {
    throw new Error(
      "token secret visibility must be all, private, or selected",
    );
  }
  const healthOptions = {
    scope,
    failurePatterns: AUTH_FAILURE_PATTERNS[plan.registry] ?? [],
    inputs: settings.verification_workflow
      ? { prm_nonce: `prm-${Date.now()}` }
      : {},
  };
  const stateFile =
    options.browserProfile &&
    path.join(path.dirname(options.browserProfile), "credential-ids.json");
  const key = `${slug}:${secret}`;
  const targets =
    settings.level === "repo"
      ? [slug]
      : (options.secretRepositories?.[`${plan.registry}:${secret}`] ?? [slug]);
  let state = {};
  let page;
  let approved = false;
  let repositorySecretPresent = false;
  let automatedTokenName;
  let automatedRevoked = false;
  let createdCredentialValue;
  const dockerHubRepository =
    plan.registry === "docker-hub" ? plan.package.name : undefined;
  const dockerHubUsername = dockerHubRepository?.split("/")[0];
  const result = await cycleCredential({
    health: async () => {
      const health = await github.health.health(secret, healthOptions);
      if (plan.registry !== "docker-hub" || health.status !== "unknown") {
        return health;
      }
      // GitHub Actions cannot verify a Docker Hub credential when the
      // verification workflow is unavailable. The registry's own token
      // service is authoritative, so replace the credential and test it
      // there instead of retaining a credential that may keep failing CI.
      return {
        ...health,
        status: "auth-failing",
        reason:
          "GitHub Actions verification was unavailable; Docker Hub registry authentication will verify the replacement",
      };
    },
    metadata: async () => {
      let metadata = await github.secrets(scope).getMetadata(secret);
      repositorySecretPresent = Boolean(metadata);
      if (!metadata && settings.level !== "repo") {
        try {
          metadata = await github.secrets({ org: owner }).getMetadata(secret);
        } catch (error) {
          if (![403, 404, 422].includes(error.status)) {
            throw error;
          }
        }
      }
      if (stateFile) {
        state = JSON.parse(
          await readFile(stateFile, "utf8").catch((error) => {
            if (error.code === "ENOENT") {
              return "{}";
            }
            throw error;
          }),
        );
      }
      const ids = trackedTokenIds(state, targets, secret);
      const currentId =
        settings.token_id ?? state[key]?.at(-1) ?? metadata?.token_id;
      const retained = Object.entries(state).some(
        ([entry, values]) =>
          !targets.some((repo) => entry === `${repo}:${secret}`) &&
          values.includes(currentId),
      );
      return metadata || ids.length
        ? {
            ...metadata,
            present: Boolean(metadata),
            token_id: retained ? undefined : currentId,
            token_ids: ids,
          }
        : null;
    },
    create: async () => {
      if (
        options.noBrowser ||
        options.browserOptions?.attach ||
        options.browserOptions?.importScope === "full"
      ) {
        throw new Error(
          "token setup requires a dedicated profile with domain-scoped sign-in import",
        );
      }
      const days =
        settings.expiry_days ?? (plan.registry === "docker-hub" ? 90 : 30);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new Error("token expiry_days must be between 1 and 90");
      }
      if (
        !approved &&
        !options.yes &&
        !/^y(?:es)?$/i.test(
          await session.prompt(
            "Create and store a scoped credential, verify it, then revoke the replaced token? [y/N] ",
          ),
        )
      ) {
        throw new Error("credential creation declined");
      }
      approved = true;
      page ??= await session.automatedPage(
        {
          ...options.browserOptions,
          importScope: "domains",
        },
        true,
      );
      const name = `prm-${repository}-${secret}-${Date.now()}`;
      await page.goto(provider.url);
      if (automateToken) {
        await session.submitPrefilledSignIn?.({ formGraceMs: 5_000 });
        const credential = await createDockerHubToken(page, { name, days });
        automatedTokenName = name;
        createdCredentialValue = credential.value;
        return credential;
      }
      await page.evaluate(
        atProvider(
          provider.url,
          tokenFormScript(
            provider,
            name,
            new Date(Date.now() + days * 86_400_000).toISOString(),
          ),
        ),
      );
      await session.submitPrefilledSignIn?.({ formGraceMs: 5_000 });
      const read = atProvider(provider.url, READ_TOKEN);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await waitForCompletion(
          session,
          () => page.evaluate(read),
          (token) =>
            token?.value ||
            token?.rejected ||
            token?.cancelled ||
            token?.throttled,
          `Review scope (${provider.scope}) and expiry, then create the token in this browser. Never paste credentials.`,
        );
        if (result.value) {
          return result;
        }
        if (result.cancelled || result.throttled) {
          throw new Error("Sign-in cancelled or throttled. No retry.");
        }
        if (!attempt) {
          options.signal?.throwIfAborted();
          console.error(
            "Sign-in rejected. Checking the registry once. Choose a different method if prompted.",
          );
          await page.goto(provider.url, { refresh: true });
        }
      }
      throw new Error("Provider rejected sign-in. No credential was stored.");
    },
    ensure: async (credential, health) => {
      const repos = targets;
      let stored = await github
        .secrets(settings.level === "repo" ? scope : { org: owner })
        .ensure(secret, {
          ...(settings.level === "repo"
            ? {}
            : visibility === "selected"
              ? { repos, visibility }
              : { visibility }),
          health,
          rotateBeforeMs: 0,
          failurePatterns: healthOptions.failurePatterns,
          acquire: async () => ({
            value: credential.value,
            expiresAt: credential.expires_at,
          }),
        });
      if (
        settings.level !== "repo" &&
        (stored.path === "organization" || visibility !== "selected")
      ) {
        for (const repo of repos) {
          const override =
            repo === slug
              ? repositorySecretPresent
              : await github.secrets({ repo }).getMetadata(secret);
          if (!override) {
            continue;
          }
          const replacement = await github.secrets({ repo }).ensure(secret, {
            health,
            rotateBeforeMs: 0,
            acquire: async () => ({
              value: credential.value,
              expiresAt: credential.expires_at,
            }),
          });
          if (replacement.valueChanged === false) {
            throw new Error(
              "gh-manager did not replace the repository credential override",
            );
          }
          if (repo === slug) {
            stored = {
              ...replacement,
              path: "repository",
              fallbackReason:
                "An existing repository secret overrides the organization secret; replaced the repository credential too.",
            };
          }
        }
      }
      if (stored.valueChanged === false) {
        throw new Error("gh-manager did not store the replacement credential");
      }
      if (stateFile) {
        recordTokenId(state, targets, secret, credential.id);
        await mkdir(path.dirname(stateFile), { recursive: true });
        await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
      }
      return stored;
    },
    test: async (stored) => {
      if (
        plan.registry === "docker-hub" &&
        createdCredentialValue &&
        dockerHubUsername &&
        dockerHubRepository
      ) {
        try {
          return {
            status: await dockerHubCredentialStatus({
              username: dockerHubUsername,
              token: createdCredentialValue,
              repository: dockerHubRepository,
            }),
          };
        } finally {
          createdCredentialValue = "";
        }
      }
      const repos = stored ? targets : [slug];
      const results = await Promise.all(
        repos.map((repo) =>
          github.health.test(secret, { ...healthOptions, scope: { repo } }),
        ),
      );
      return {
        status: results.some((item) => item.status === "auth-failing")
          ? "auth-failing"
          : results.every((item) => item.status === "ok")
            ? "ok"
            : "unknown",
      };
    },
    revoke: async (id) => {
      if (automateToken && automatedTokenName) {
        await revokeDockerHubTokens(page, {
          createUrl: provider.url,
          prefix: [
            `prm-${repository}-${secret}`,
            `prm-${repository}-${plan.registry}`,
            `prm-${repository}-${plan.registry.replaceAll("-", "")}`,
          ],
          keepName: automatedTokenName,
          prepare: () =>
            session.submitPrefilledSignIn?.({ formGraceMs: 5_000 }),
        });
        automatedRevoked = true;
        return;
      }
      await page.goto(provider.url.replace(/\/create$/, ""));
      await session.submitPrefilledSignIn?.({ formGraceMs: 5_000 });
      await waitForCompletion(
        session,
        () => page.evaluate(revokedScript(id)),
        (result) => result === true,
        "Revoke the replaced registry token in this browser.",
      );
    },
    revoked: (id) =>
      automatedRevoked ? true : page.evaluate(revokedScript(id)),
  });
  if (stateFile && result.changed) {
    completeRotation(state, targets, secret, result.token_id);
    await writeFile(stateFile, JSON.stringify(state), { mode: 0o600 });
  }
  session.outcome = {
    status: result.changed ? "configured" : "complete",
    secret,
    ...(result.path ? { secret_scope: result.path } : {}),
    ...(result.fallbackReason
      ? { fallback_reason: result.fallbackReason }
      : {}),
  };
}
