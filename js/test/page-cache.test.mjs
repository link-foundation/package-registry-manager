import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { cachedPageResult, PAGE_CACHE_TTL_MS } from "../src/page-cache.mjs";

test("page results are reused for one hour", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-page-cache-"));
  const file = path.join(root, "cache.json");
  const result = path.join(root, "result.lino");
  await writeFile(result, "value");
  let loads = 0;
  const load = async () => {
    loads += 1;
    return result;
  };
  try {
    const now = Date.now();
    assert.equal(
      await cachedPageResult({ file, key: "page", now }, load),
      result,
    );
    assert.equal(
      await cachedPageResult(
        { file, key: "page", now: now + PAGE_CACHE_TTL_MS - 1 },
        load,
      ),
      result,
    );
    assert.equal(loads, 1);
    assert.equal(
      await cachedPageResult(
        { file, key: "page", now: now + PAGE_CACHE_TTL_MS },
        load,
      ),
      result,
    );
    assert.equal(loads, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing cached files are collected again", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-page-cache-"));
  const file = path.join(root, "cache.json");
  const result = path.join(root, "result.lino");
  await writeFile(result, "value");
  let loads = 0;
  const load = async () => {
    loads += 1;
    return result;
  };
  try {
    const now = Date.now();
    await cachedPageResult({ file, key: "page", now }, load);
    await rm(result);
    await cachedPageResult({ file, key: "page", now: now + 1 }, load);
    assert.equal(loads, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("opaque keys and pruning remove one-time markers even on a cache hit", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "prm-page-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "cache.json"),
    result = path.join(root, "page.lino");
  await writeFile(result, "ok");
  const opts = { file, key: "https://example.org/SECRET?token=SECRET" };
  await cachedPageResult(opts, async () => result);
  const contents = await readFile(file, "utf8");
  assert.doesNotMatch(contents, /SECRET/);
  await writeFile(
    file,
    JSON.stringify({
      ...JSON.parse(contents),
      SECRET: { at: 0, file: result },
    }),
  );
  await cachedPageResult(opts, async () => assert.fail("expected hit"));
  assert.equal(await readFile(file, "utf8"), contents);
});
