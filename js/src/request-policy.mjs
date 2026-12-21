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
  const cache = options.probeReads;
  if (!cache) {
    return registryDocument(url, options, "json");
  }
  if (!cache.has(url)) {
    cache.set(url, registryDocument(url, options, "json"));
  }
  return cache.get(url);
}

/** Retry both the GET and the body read. Only a 404 proves absence. */
export async function registryDocument(url, options, format) {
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
        ((crates && [403, 429].includes(response.status)) ||
          (format === "text" &&
            [408, 429, 500, 502, 503, 504].includes(response.status))) &&
        attempt + 1 < attempts
      ) {
        const wait = retryDelay(response.headers?.get("retry-after"), attempt);
        await response.body?.cancel();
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
