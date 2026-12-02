import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const FILE_LIMIT = 1024 * 1024;
const BYTE_LIMIT = 16 * FILE_LIMIT;
const PATH_LIMIT = 1_000;
const IGNORED = new Set([
  ".git",
  ".package-registry-manager",
  ".venv",
  "node_modules",
  "target",
  "vendor",
]);
const TEST_DIRECTORIES = new Set([
  "tests",
  "test",
  "fixtures",
  "__fixtures__",
  "__tests__",
  "examples",
  "docs",
  "experiments",
  "case-studies",
]);
const EXCLUDED = new Set(["docs", "experiments", "case-studies", "dev/log"]);
const CONFIG = ".package-registry-manager.json";

function excludedManifest(name) {
  const directory = /(?:^|\/)dev\/log\//.test(name)
    ? "dev/log"
    : name
        .split("/")
        .slice(0, -1)
        .find((part) => TEST_DIRECTORIES.has(part));
  return EXCLUDED.has(directory);
}

function matcher(glob) {
  const parts = glob.match(/\*\*\/|\*\*|\*|\?|./gs);
  return new RegExp(
    `^${parts.map((part) => ({ "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" })[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}$`,
  );
}

function isScanBlob(entry) {
  if (
    entry?.type !== "blob" ||
    entry.mode === "120000" ||
    !SHA.test(entry.sha) ||
    typeof entry.path !== "string"
  ) {
    return false;
  }
  const parts = entry.path.split("/");
  return (
    !/[\\:\0]/.test(entry.path) &&
    !parts.some(
      (part) => !part || part === "." || part === ".." || part === ".git",
    ) &&
    !parts.slice(0, -1).some((part) => IGNORED.has(part))
  );
}

/** Read only the tree through a shallow, checkout-free partial clone. */
export async function cloneScanTree(slug, ref, execute = run) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || !SHA.test(ref)) {
    throw new Error(
      "a partial clone requires a valid repository and commit SHA",
    );
  }
  const cwd = await mkdtemp(path.join(os.tmpdir(), "prm-scan-tree-"));
  const git = (args) =>
    execute("git", args, {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 32 * FILE_LIMIT,
      timeout: 120_000,
    });
  try {
    await git(["init", "--quiet", "--bare"]);
    const result = await git([
      "-c",
      "credential.helper=",
      "-c",
      "credential.helper=!gh auth git-credential",
      "fetch",
      "--quiet",
      "--depth=1",
      "--filter=blob:none",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      `https://github.com/${slug}.git`,
      ref,
    ]);
    if (/filtering not recognized|ignoring filter/i.test(result.stderr)) {
      throw Object.assign(
        new Error("GitHub did not honor the partial-clone filter"),
        { status: 422 },
      );
    }
    const { stdout } = await git(["ls-tree", "-r", "-z", "FETCH_HEAD"]);
    return stdout
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [mode, type, sha] = line.slice(0, tab).split(" ");
        return { mode, type, sha, path: line.slice(tab + 1) };
      });
  } catch (error) {
    if (error.status) {
      throw error;
    }
    throw new Error(
      `partial clone failed: ${error.code ?? "Git tree unavailable"}`,
      { cause: error },
    );
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
}

async function retryRead(action, description, { pause, progress }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (
        attempt === 2 ||
        (error.status && error.status < 500 && error.status !== 408)
      ) {
        throw error;
      }
      const wait = 500 * 2 ** attempt;
      progress(`${description}; retry ${attempt + 1}/2 in ${wait}ms`);
      await pause(wait);
    }
  }
}

/** One index and one request budget for manifests, referenced scripts and sidecars. */
export function openScanFiles({
  slug,
  ref,
  request,
  clone = cloneScanTree,
  limit = 256,
  pause = sleep,
  progress = () => {},
}) {
  const base = `/repos/${slug}/git`;
  const retry = (action, description) =>
    retryRead(action, `${slug} ${description}`, { pause, progress });
  let tree;
  let requests = 0;
  let bytes = 0;
  let deliveredBytes = 0;
  const delivered = new Set();
  const contents = new Map();
  const loadTree = async () => {
    if (!ref) {
      throw new Error("GitHub did not return a default branch");
    }
    const data = await retry(async () => {
      const result = await request(
        `${base}/trees/${encodeURIComponent(ref)}?recursive=1`,
      );
      if (result?.empty) {
        return { tree: [] };
      }
      if (!Array.isArray(result?.tree)) {
        throw new Error("GitHub returned an unreadable Git tree");
      }
      return result;
    }, "Git tree unavailable");
    if (!data.truncated) {
      return data.tree;
    }
    if (!SHA.test(ref)) {
      throw new Error("a partial clone requires the default branch commit SHA");
    }
    progress(
      `${slug} Git tree was truncated; indexing a shallow partial clone`,
    );
    const sizes = new Map(
      data.tree.filter(isScanBlob).map(({ sha, size }) => [sha, size]),
    );
    return (
      await retry(() => clone(slug, ref), "partial clone unavailable")
    ).map((entry) => ({ ...entry, size: entry.size ?? sizes.get(entry.sha) }));
  };
  const priority = (name) =>
    name.startsWith(".github/workflows/") || name === CONFIG
      ? 0
      : name.split("/").length;
  const read = async (patterns, excludeUnpublishedDirectories = false) => {
    tree ??= (await loadTree())
      .filter(isScanBlob)
      .sort(
        (a, b) =>
          priority(a.path) - priority(b.path) ||
          (a.path < b.path ? -1 : Number(a.path !== b.path)),
      );
    const matchers = patterns.map(matcher);
    const files = [];
    const errors = [];
    let explicitlyPublished;
    if (excludeUnpublishedDirectories) {
      const settings = await read([CONFIG]);
      try {
        const publish = JSON.parse(settings.files[0]?.content ?? "{}").publish;
        if (
          !settings.errors.length &&
          (publish === undefined || Array.isArray(publish))
        ) {
          explicitlyPublished = new Set(publish);
        }
      } catch {
        // Keep the manifests when the existing inspector must diagnose the settings.
      }
    }
    let omitted = 0;
    for (const entry of tree) {
      if (!matchers.some((match) => match.test(entry.path))) {
        continue;
      }
      if (
        explicitlyPublished &&
        excludedManifest(entry.path) &&
        !explicitlyPublished.has(entry.path)
      ) {
        continue;
      }
      if (files.length + errors.length >= PATH_LIMIT) {
        omitted++;
        continue;
      }
      if (!contents.has(entry.sha)) {
        if (
          requests >= limit ||
          bytes >= BYTE_LIMIT ||
          entry.size > FILE_LIMIT ||
          entry.size > BYTE_LIMIT - bytes
        ) {
          omitted++;
          continue;
        }
        requests++;
        try {
          const decoded = await retry(async () => {
            const blob = await request(`${base}/blobs/${entry.sha}`);
            if (
              blob?.encoding !== "base64" ||
              typeof blob.content !== "string"
            ) {
              throw new Error("GitHub returned unreadable file content");
            }
            return Buffer.from(blob.content, "base64");
          }, "Git blob unavailable");
          if (
            decoded.length > FILE_LIMIT ||
            decoded.length > BYTE_LIMIT - bytes
          ) {
            contents.set(entry.sha, null);
          } else {
            contents.set(entry.sha, {
              content: decoded.toString("utf8"),
              size: decoded.length,
            });
            bytes += decoded.length;
          }
        } catch (error) {
          contents.set(entry.sha, { message: error.message });
        }
      }
      const result = contents.get(entry.sha);
      if (result?.content !== undefined) {
        if (!delivered.has(entry.path)) {
          if (
            delivered.size >= PATH_LIMIT ||
            result.size > BYTE_LIMIT - deliveredBytes
          ) {
            omitted++;
            continue;
          }
          delivered.add(entry.path);
          deliveredBytes += result.size;
        }
        files.push({
          path: entry.path,
          sha: entry.sha,
          content: result.content,
        });
      } else if (result) {
        errors.push({
          stage: "discovery",
          manifest: entry.path,
          message: result.message,
        });
      } else {
        omitted++;
      }
    }
    if (omitted) {
      errors.push({
        stage: "discovery",
        message: `${omitted} matching files omitted by the ${limit}-blob limit, path limit or byte limits`,
      });
    }
    return { files, errors };
  };
  return read;
}

/** GitHub's 409 only denotes an empty repository when the body confirms it. */
export function scanResponse(status, body) {
  if (status >= 200 && status < 300) {
    return body;
  }
  if (status === 409 && /git repository is empty/i.test(body?.message ?? "")) {
    return { empty: true };
  }
  throw Object.assign(new Error(`GitHub HTTP ${status}`), { status });
}

async function fetchScanResponse(endpoint, token, fetcher) {
  const response = await fetcher(`https://api.github.com${endpoint}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "package-registry-manager",
    },
    signal: AbortSignal.timeout(30_000),
  });
  const maximum = endpoint.includes("/blobs/") ? 2 * FILE_LIMIT : BYTE_LIMIT;
  const tooLarge = () =>
    Object.assign(new Error("GitHub response exceeds the scan byte limit"), {
      status: 422,
    });
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks = [];
  let bytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > maximum) {
        throw tooLarge();
      }
      chunks.push(chunk);
    }
  }
  let body = null;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    // The tree reader retries an unreadable successful response.
  }
  return { status: response.status, headers: response.headers, body };
}

function rateWait(response, attempt) {
  const retry = response.headers.get("retry-after");
  const limited =
    response.status === 429 ||
    (response.status === 403 &&
      (retry ||
        response.headers.get("x-ratelimit-remaining") === "0" ||
        /rate limit/i.test(response.body?.message ?? "")));
  if (!limited) {
    return 0;
  }
  const reset =
    response.headers.get("x-ratelimit-remaining") === "0"
      ? Number(response.headers.get("x-ratelimit-reset")) * 1000
      : 0;
  const delay = retry
    ? /^\d+$/.test(retry)
      ? Number(retry) * 1000
      : Date.parse(retry) - Date.now()
    : 60_000;
  return Math.max(1000 * 2 ** attempt, delay || 0, reset - Date.now());
}

export async function requestScan(
  endpoint,
  token,
  { fetcher = fetch, progress = () => {}, pause = sleep } = {},
) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchScanResponse(endpoint, token, fetcher);
    const wait = rateWait(response, attempt);
    if (!wait || attempt >= 3 || wait > 120_000) {
      if (wait > 120_000) {
        progress(
          `GitHub rate-limit wait is ${wait}ms; resume after the limit resets`,
        );
      }
      return scanResponse(response.status, response.body);
    }
    progress(
      `GitHub read rate limited (HTTP ${response.status}); retry ${attempt + 1}/3 in ${wait}ms`,
    );
    await pause(wait);
  }
}

/** Stdio transport used by the Rust CLI, which already requires Node for gh-manager. */
export async function serveScanFiles(slug, ref) {
  const progress = (line) => process.stderr.write(`${line}\n`);
  let token;
  try {
    token = (
      await run("gh", ["auth", "token", "--hostname", "github.com"])
    ).stdout.trim();
  } catch {
    // The child error can contain stdout from the credential command.
    progress("GitHub authentication failed. Run gh auth login and try again.");
    process.exitCode = 1;
    return;
  }
  const request = (endpoint) =>
    requestScan(endpoint, token, {
      progress: (line) => progress(`${slug} ${line}`),
    });
  const read = openScanFiles({ slug, ref, request, progress });
  for await (const line of createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })) {
    let result;
    try {
      const { patterns, excludeUnpublishedDirectories } = JSON.parse(line);
      result = await read(patterns, excludeUnpublishedDirectories);
    } catch (error) {
      result = { error: error.message };
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}
