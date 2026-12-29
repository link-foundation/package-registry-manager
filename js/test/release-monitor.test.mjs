import { test } from "node:test";
import assert from "node:assert/strict";
import { retryingGithubFetch } from "../src/github.mjs";
import { packageStatuses, waitForReleaseStatus } from "../src/status.mjs";

const timeout = () =>
  Object.assign(new TypeError("fetch failed"), {
    cause: { code: "UND_ERR_CONNECT_TIMEOUT" },
  });
test("one read budget covers transport, rate limits and truncated JSON", async () => {
  const waits = [];
  let count = 0;
  const fetch = retryingGithubFetch({
    sleep: async (ms) => waits.push(ms),
    githubFetch: async () => {
      count++;
      if (count === 1) {
        throw timeout();
      }
      if (count === 2) {
        return new globalThis.Response("", {
          status: 429,
          headers: { "retry-after": "3" },
        });
      }
      if (count === 3) {
        return new globalThis.Response('{"jobs":');
      }
      return globalThis.Response.json({ id: 42 });
    },
  });
  assert.deepEqual(
    await (
      await fetch("https://api.github.com/repos/a/b/actions/runs/42")
    ).json(),
    { id: 42 },
  );
  assert.deepEqual(waits, [1000, 3000, 4000]);
});
test("aborts, unavailable reads and lost dispatch acknowledgements", async () => {
  for (const [method, abort, calls] of [
    ["GET", true, 1],
    ["GET", false, 4],
    ["POST", false, 1],
    ["PATCH", false, 1],
  ]) {
    let count = 0;
    const controller = new globalThis.AbortController();
    const fetch = retryingGithubFetch({
      sleep: async () => {
        if (abort) {
          controller.abort();
        }
      },
      githubFetch: async () => {
        count++;
        throw timeout();
      },
    });
    await assert.rejects(
      fetch("https://api.github.com/repos/a/b", {
        method,
        signal: controller.signal,
      }),
      abort ? /abort/i : /fetch failed/,
    );
    assert.equal(count, calls);
  }
});
test("monitor stays on one attempt through queue and unavailable responses", async () => {
  const waits = [];
  let n = 0;
  const result = await waitForReleaseStatus({
    slug: "a/b",
    workflow: "ci.yml",
    runId: 42,
    intervalMs: 1,
    sleep: async (ms) => waits.push(ms),
    capture: async ({ command }) => {
      assert.ok(command.args.includes("42"));
      if (++n > 2) {
        return { code: 1, stderr: "UND_ERR_CONNECT_TIMEOUT" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          databaseId: 42,
          attempt: 2,
          headSha: "abc",
          status: "queued",
          jobs: [],
        }),
      };
    },
  });
  assert.equal(result.state, "unavailable");
  assert.equal(result.job_count, null);
  assert.equal(result.run.attempt, 2);
  assert.equal(result.run.head_sha, "abc");
  assert.equal(waits[1], 2);
  assert.equal(n, 6);
  const [row] = packageStatuses(
    [
      {
        name: "A.Lib",
        workflow: "ci.yml",
        version: "1.0.0",
        registry: "nuget",
        publishable: true,
        expected_version_exists: true,
      },
    ],
    result,
  );
  assert.equal(row.state, "published");
  assert.equal(row.expected_version_exists, true);
});
