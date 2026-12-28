import { githubPages } from "./github-pages.mjs";
import { delay, retryDelay } from "./request-policy.mjs";
import { requestScan, scanResponse } from "./account-tree.mjs";
import {
  createRestClient,
  resolveToken,
  createRepoManager,
  createRunManager,
  createSecretHealth,
  createSecretManager,
  createVariableManager,
  createRepairVerifier,
} from "@link-foundation/gh-manager";

/** GitHub-only operations, supplied by the installed gh-manager library. */
export function githubServices(options = {}) {
  const { token } = resolveToken(options);
  if (!token && !options.rest) {
    throw new Error(
      "sign in to GitHub with gh auth login before scanning or setting secrets",
    );
  }
  const fetcher = retryingGithubFetch(options);
  const rest = options.rest ?? createRestClient({ token, fetch: fetcher });
  const log = {
    debug: (message) => {
      if (options.verbose) {
        console.error(message);
      }
    },
  };
  const context = { rest, log };
  return {
    rest,
    scanRequest: async (endpoint) => {
      if (!options.rest) {
        return requestScan(endpoint, token, {
          fetcher: options.githubFetch,
          progress:
            options.scanProgress ??
            (options.verbose ? console.error : undefined),
          pause: options.sleep,
        });
      }
      if (!rest.send) {
        return rest.request(endpoint);
      }
      const { status, body } = await rest.send(endpoint);
      return scanResponse(status, body);
    },
    repos: createRepoManager(context),
    runs: {
      ...createRunManager(context),
      async jobs(target, id, { attempt, cache } = {}) {
        const slug =
          typeof target === "string"
            ? target
            : `${target.owner}/${target.name}`;
        if (
          !/^[\w.-]+\/[\w.-]+$/.test(slug) ||
          !Number.isSafeInteger(id) ||
          id <= 0 ||
          (attempt !== undefined &&
            (!Number.isSafeInteger(attempt) || attempt <= 0))
        ) {
          throw new Error("Invalid repository, run or attempt");
        }
        return githubPages(
          (path) => rest.request(path),
          `/repos/${slug}/actions/runs/${id}${attempt ? `/attempts/${attempt}` : ""}/jobs`,
          "jobs",
          cache,
        );
      },
    },
    health: createSecretHealth(context),
    variables: (scope) => createVariableManager({ ...context, scope }),
    repair: createRepairVerifier(context),
    secrets: (scope) => {
      if (typeof scope.repo === "string") {
        const [owner, name, extra] = scope.repo.split("/");
        if (!owner || !name || extra !== undefined) {
          throw new Error("invalid repository secret scope");
        }
        scope = { ...scope, repo: { owner, name } };
      }
      return createSecretManager({ ...context, scope });
    },
  };
}

/** Retry rate-limited reads before gh-manager consumes response headers. */
export function retryingGithubFetch(options = {}) {
  return async (url, init = {}) => {
    const fetcher = options.githubFetch ?? globalThis.fetch;
    for (let attempt = 0; ; attempt++) {
      const response = await fetcher(url, init);
      if (
        ![403, 429].includes(response.status) ||
        attempt >= 3 ||
        !["GET", "HEAD"].includes(init.method ?? "GET")
      ) {
        return response;
      }
      const after = response.headers?.get("retry-after");
      const remaining = response.headers?.get("x-ratelimit-remaining");
      const limited =
        response.status === 429 ||
        Boolean(after) ||
        remaining === "0" ||
        /rate limit/i.test(await response.clone().text());
      if (!limited) {
        return response;
      }
      const reset =
        remaining === "0"
          ? Number(response.headers?.get("x-ratelimit-reset")) * 1000 -
            Date.now()
          : 0;
      const wait = Math.max(
        retryDelay(after, attempt),
        after ? 0 : 60_000,
        Number.isFinite(reset) ? reset : 0,
      );
      const progress =
        options.scanProgress ?? (options.verbose ? console.error : undefined);
      if (wait > 120_000) {
        progress?.(
          `GitHub rate-limit wait is ${wait}ms; resume after the limit resets`,
        );
        return response;
      }
      progress?.(
        `GitHub read rate limited (HTTP ${response.status}); retry ${attempt + 1}/3 in ${wait}ms`,
      );
      await response.body?.cancel();
      await (options.sleep ?? delay)(wait);
    }
  };
}
