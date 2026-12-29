import { readFileSync } from "node:fs";
import { githubPages } from "./github-pages.mjs";
import { setTimeout as pause } from "node:timers/promises";
import { retryDelay } from "./request-policy.mjs";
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

export const githubClientVersion = JSON.parse(
  readFileSync(
    new URL(
      "../package.json",
      import.meta.resolve("@link-foundation/gh-manager"),
    ),
    "utf8",
  ),
).version;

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

// gh-manager sends once and accepts non-JSON bodies. Validate API reads here,
// before an incomplete response can be interpreted as an empty collection.
function transient(error) {
  return (
    error.name !== "AbortError" &&
    /UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET)|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|fetch failed|terminated|timed? ?out/i.test(
      [error.code, error.cause?.code, error.message].join(" "),
    )
  );
}

export function retryingGithubFetch(options = {}) {
  return async (url, init = {}) => {
    const fetcher = options.githubFetch ?? globalThis.fetch;
    const method = (init.method ?? url.method ?? "GET").toUpperCase();
    const signal = init.signal ?? options.signal ?? url.signal;
    const send = () => fetcher(url, signal ? { ...init, signal } : init);
    signal?.throwIfAborted();
    if (!["GET", "HEAD"].includes(method)) {
      return send();
    }
    const progress =
      options.scanProgress ?? (options.verbose ? console.error : undefined);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      let response;
      let wait = retryDelay(null, attempt);
      let reason = "unavailable";
      try {
        response = await send();
        if ([403, 429].includes(response.status)) {
          const after = response.headers?.get("retry-after");
          const remaining = response.headers?.get("x-ratelimit-remaining");
          if (
            response.status === 403 &&
            !after &&
            remaining !== "0" &&
            !/rate limit/i.test(await response.clone().text())
          ) {
            return response;
          }
          const reset =
            remaining === "0"
              ? Number(response.headers?.get("x-ratelimit-reset")) * 1000 -
                Date.now()
              : 0;
          wait = Math.max(
            retryDelay(after, attempt),
            after ? 0 : 60000,
            Number.isFinite(reset) ? reset : 0,
          );
          reason = `rate limited (HTTP ${response.status})`;
        } else {
          // gh-manager's job discovery and our pagination own HTTP 502–504.
          if (
            method === "GET" &&
            response.status === 200 &&
            response.clone &&
            init.redirect !== "manual" &&
            !/\/logs(?:\?|$)/.test(url) &&
            (/json/i.test(response.headers?.get("content-type") ?? "") ||
              /^https:\/\/api\.github\.com\//.test(url))
          ) {
            try {
              await response.clone().json();
            } catch (error) {
              if (error.name !== "SyntaxError") {
                throw error;
              }
              throw Object.assign(
                new Error("GitHub returned incomplete JSON"),
                { code: "INVALID_JSON" },
              );
            }
          }
          return response;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (
          attempt >= 3 ||
          !(transient(error) || error.code === "INVALID_JSON")
        ) {
          throw error;
        }
      }
      if (attempt >= 3 || wait > 120000) {
        if (wait > 120000) {
          progress?.(
            `GitHub rate-limit wait is ${wait}ms; resume after the limit resets`,
          );
        }
        return response;
      }
      progress?.(`GitHub read ${reason}; retry ${attempt + 1}/3 in ${wait}ms`);
      await response?.body?.cancel().catch(() => {});
      if (options.sleep) {
        await options.sleep(wait);
      } else {
        await pause(wait, undefined, { signal });
      }
    }
  };
}
