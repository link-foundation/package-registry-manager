import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export const PAGE_CACHE_TTL_MS = 3_600_000;

async function readCache(file) {
  if (!file) {
    return {};
  }
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) {
      return {};
    }
    throw error;
  }
}

async function exists(file) {
  return stat(file)
    .then(() => true)
    .catch(() => false);
}

export async function cachedPageResult(
  { file, key, ttlMs = PAGE_CACHE_TTL_MS, now = Date.now() },
  load,
) {
  if (!file || !key) {
    return load();
  }
  const cache = await readCache(file);
  const hit = cache[key];
  if (hit && now - hit.at < ttlMs && (await exists(hit.file))) {
    return hit.file;
  }
  const result = await load();
  if (!result) {
    return result;
  }
  cache[key] = { at: now, file: result };
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(cache), { mode: 0o600 });
  return result;
}
