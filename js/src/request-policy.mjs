/** A queue shared by every client in this process. Request starts are >=1s apart. */
export function createRequestLimiter({ now = Date.now, sleep = delay } = {}) {
  let queue = Promise.resolve();
  let next = 0;
  return () => {
    const permit = queue.then(async () => {
      const wait = next - now();
      if (wait > 0) {
        await sleep(wait);
      }
      next = now() + 1000;
    });
    queue = permit.catch(() => {});
    return permit;
  };
}
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const cratesPermit = createRequestLimiter();

/** Retry-After supports delay seconds and HTTP dates. Never retry early. */
export function retryDelay(value, attempt, now = Date.now()) {
  const seconds = value !== null && value !== undefined ? Number(value) : NaN;
  const until = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - now;
  return Math.max(1000 * 2 ** attempt, Number.isFinite(until) ? until : 0);
}

/** Identifies the tool to registry APIs, as crates.io asks of clients. */
export const USER_AGENT =
  "package-registry-manager (+https://github.com/link-foundation/package-registry-manager)";

/**
 * Fetches a JSON document: returns the parsed body, `null` for 404, or
 * `undefined` when the state cannot be determined.
 */
export function getJson(url, options = {}) {
  return registryDocument(url, options, "json");
}

// Cache the result and diagnostics together so each manifest gets its own errors.
export async function registryDocument(url, options, format) {
  const cache = options.probeReads;
  if (!cache) {
    return readDocument(url, options, format);
  }
  const key = `${format} ${url}`;
  if (!cache.has(key)) {
    const errors = [];
    const pending = readDocument(
      url,
      { ...options, onError: (error) => errors.push(error) },
      format,
    ).then((value) => ({ value, errors }));
    cache.set(key, pending);
  }
  const pending = cache.get(key);
  const { value, errors } = await pending;
  if (value === undefined && cache.get(key) === pending) {
    cache.delete(key);
  }
  for (const error of errors) {
    options.onError?.(error);
  }
  return value;
}

async function readDocument(url, options, format) {
  const fetcher = options.fetch ?? globalThis.fetch;
  const crates = new URL(url).hostname === "crates.io";
  const attempts = 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (crates) {
        await (options.requestLimiter ?? cratesPermit)();
      }
      const response = await fetcher(url, {
        headers: {
          accept: format === "json" ? "application/json" : "*/*",
          "user-agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      if (options.verbose) {
        console.error(
          `GET ${url} -> ${response.status} (attempt ${attempt + 1})`,
        );
      }
      if (response.status === 404) {
        return null;
      }
      if (
        ((crates && response.status === 403) ||
          [408, 429, 500, 502, 503, 504].includes(response.status)) &&
        attempt + 1 < attempts
      ) {
        const wait = retryDelay(response.headers?.get("retry-after"), attempt);
        await response.body?.cancel();
        if (wait > 60000) {
          options.onError?.({
            stage: "registry",
            http_status: response.status,
            message: "registry retry delay exceeds one minute",
          });
          return undefined;
        }
        await (options.sleep ?? delay)(wait);
        continue;
      }
      if (!response.ok) {
        options.onError?.({
          stage: "registry",
          http_status: response.status,
          message: `registry lookup returned HTTP ${response.status}`,
        });
        return undefined;
      }
      return (await response[format]()) ?? undefined;
    } catch (error) {
      const transient = ["AbortError", "TimeoutError", "TypeError"].includes(
        error.name,
      );
      const retry = transient && attempt + 1 < attempts;
      if (options.verbose) {
        console.error(
          `GET ${url} failed (attempt ${attempt + 1}): ${error.message}${retry ? "; retrying" : ""}`,
        );
      }
      if (retry) {
        await (options.sleep ?? delay)(retryDelay(null, attempt));
        continue;
      }
      options.onError?.({
        stage: "registry",
        message:
          format === "text"
            ? `${error.name}: ${error.message}${error.cause?.code ? ` (${error.cause.code})` : ""}`
            : `registry lookup failed (${error.name})`,
      });
      return undefined;
    }
  }
}

/** Bound concurrent probes independently for each registry, keeping manifest order. */
export async function mapRegistryPackages(packages, probe) {
  const results = new Array(packages.length);
  const queues = Map.groupBy(packages.keys(), (i) => packages[i].registry);
  await Promise.all(
    [...queues.values()].flatMap((indices) => {
      const items = indices.values();
      return Array.from({ length: Math.min(4, indices.length) }, async () => {
        for (const i of items) {
          results[i] = await probe(packages[i]);
        }
      });
    }),
  );
  return results;
}
