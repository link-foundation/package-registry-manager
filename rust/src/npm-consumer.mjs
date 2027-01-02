import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const registry = "https://registry.npmjs.org";
const validName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/;
const validVersion = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

// A cached negative answer can outlive the upload by several minutes.
function cacheDelay(response) {
  const header = (name) => response?.headers?.get(name);
  const lifetime = Number(
    /(?:^|,)\s*max-age=(\d+)/i.exec(header("cache-control"))?.[1] ?? 0,
  );
  const age = Number(header("age") ?? 0);
  const retry = header("retry-after");
  const after = Number.isFinite(Number(retry))
    ? Number(retry) * 1000
    : Date.parse(retry) - Date.now();
  return Math.max(0, (lifetime - (age >= 0 ? age : 0)) * 1000, after || 0);
}

async function read(url, options, state) {
  for (let attempt = 0; attempt < 4; attempt++) {
    delete state.last_http_status;
    let response;
    try {
      response = await (options.fetch ?? fetch)(url, {
        redirect: "error",
        signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
      });
      if (options.verbose) {
        console.error(
          `npm public read ${attempt + 1}: HTTP ${response.status}`,
        );
      }
      state.last_http_status = response.status;
      if (response.status === 200) {
        delete state.retry_after_ms;
        return response;
      }
      await response.body?.cancel();
      if (![404, 408, 429, 500, 502, 503, 504].includes(response.status)) {
        return;
      }
    } catch {
      /* A transient network error is not evidence of absence. */
    }
    const remaining = cacheDelay(response);
    state.retry_after_ms = Math.max(1000 * 2 ** attempt, remaining);
    if (attempt === 3 && response?.status === 404 && remaining === 0) {
      state.uncached_missing = true;
    }
    if (attempt === 3 || state.retry_after_ms > 300000) {
      return;
    }
    await (options.sleep ?? delay)(state.retry_after_ms);
  }
}

// No lifecycle scripts or package code. Verify the consumer's actual bin links
// in a clean prefix and cache without ambient npm credentials.
async function consumerCheck(doc) {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-consumer-"));
  try {
    const spec = `${doc.name}@${doc.version}`;
    await promisify(execFile)(
      "npm",
      [
        "install",
        spec,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--fetch-retries=0",
        `--registry=${registry}`,
        "--userconfig",
        path.join(root, "npmrc"),
        "--globalconfig",
        path.join(root, "globalrc"),
        "--cache",
        path.join(root, "cache"),
      ],
      {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root },
        timeout: 90000,
      },
    );
    const modules = path.join(root, "node_modules");
    const installed = path.join(modules, doc.name);
    const manifest = JSON.parse(
      await readFile(path.join(installed, "package.json"), "utf8"),
    );
    const lock = JSON.parse(
      await readFile(path.join(root, "package-lock.json"), "utf8"),
    );
    if (
      manifest.name !== doc.name ||
      manifest.version !== doc.version ||
      lock.packages[`node_modules/${doc.name}`]?.integrity !==
        doc.dist.integrity
    ) {
      return {};
    }
    const bins =
      typeof manifest.bin === "string"
        ? { [doc.name.split("/").at(-1)]: manifest.bin }
        : manifest.bin;
    const linked = [];
    for (const [name, target] of Object.entries(bins ?? {})) {
      if (!/^[\w.-]+$/.test(name) || typeof target !== "string") {
        continue;
      }
      try {
        const file = await realpath(path.join(modules, ".bin", name));
        if (
          file.startsWith(installed + path.sep) &&
          file === path.resolve(installed, target) &&
          (await stat(file)).mode & 0o111
        ) {
          linked.push(name);
        }
      } catch {
        /* An absent link does not establish why a CLI is unavailable. */
      }
    }
    return { publicly_installable: true, linked_bins: linked };
  } catch {
    return { consumer_check: "install-failed" };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function npmArtifact(
  name,
  version,
  options = {},
  document,
  origin = registry,
) {
  const state = {
    integrity_valid: false,
    tarball_downloadable: null,
    tarball_verified: null,
    publicly_installable: null,
  };
  if (!validName.test(name) || !validVersion.test(version)) {
    return state;
  }
  try {
    const doc =
      document ??
      (await (
        await read(
          `${origin}/${name.replaceAll("/", "%2F")}/${version}`,
          options,
          state,
        )
      )?.json());
    if (!doc && state.uncached_missing) {
      state.version_absent = true;
    }
    if (doc?.name !== name || doc.version !== version) {
      return state;
    }
    state.version_visible = true;
    const sri = doc.dist?.integrity;
    state.integrity_valid =
      /^sha512-[A-Za-z0-9+/]{86}==$/.test(sri) &&
      Buffer.from(sri.slice(7), "base64").toString("base64") === sri.slice(7);
    if (!state.integrity_valid || !doc.dist.tarball) {
      return state;
    }
    const url = new URL(doc.dist.tarball);
    if (
      url.origin !== new URL(origin).origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return state;
    }
    const response = await read(url.href, options, state);
    if (!response?.body) {
      state.tarball_downloadable =
        state.last_http_status === 404 ? false : null;
      return state;
    }
    const hash = createHash("sha512");
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 128 * 1024 * 1024) {
        return state;
      }
      hash.update(chunk);
    }
    state.tarball_downloadable = true;
    state.tarball_verified = `sha512-${hash.digest("base64")}` === sri;
    if (state.tarball_verified && options.consumer && origin === registry) {
      Object.assign(state, await (options.consumerCheck ?? consumerCheck)(doc));
    }
  } catch {
    /* Unknown evidence must never authorize another publication. */
  }
  return state;
}
