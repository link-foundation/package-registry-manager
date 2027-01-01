import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { attachRegistryBrowser } from "../src/registry-target.mjs";

const wsEndpoint = "ws://localhost:1234/devtools/browser/private-id";
const destination = "https://www.npmjs.com/login";
const unsupported =
  "Protocol error (Browser.setDownloadBehavior): Browser context management is not supported";

test("live CDP attachment preserves defaults and opens only the requested first target", async (t) => {
  const pages = [];
  const targets = [];
  const page = { url: () => destination };
  const client = {
    detach: async () => {},
    async send(method, options) {
      if (method === "Target.createTarget") {
        targets.push(options);
        pages.push(page);
        return { targetId: "abc" };
      }
      assert.equal(method, "Target.getTargetInfo");
      return { targetInfo: { targetId: "abc" } };
    },
  };
  const context = { pages: () => pages, newCDPSession: async () => client };
  const close = t.mock.fn(async () => {});
  const connect = t.mock.method(
    chromium,
    "connectOverCDP",
    async (endpoint, options) => {
      assert.equal(endpoint, wsEndpoint);
      if (!options.noDefaults) {
        throw new Error(unsupported);
      }
      assert.equal(options.timeout, 10000);
      return {
        contexts: () => [context],
        newBrowserCDPSession: async () => client,
        close,
      };
    },
  );
  for (const created of [true, undefined]) {
    const result = await attachRegistryBrowser({ wsEndpoint, destination });
    assert.equal(result.page, page);
    assert.equal(result.created, created);
    await result.detach();
  }
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(close.mock.callCount(), 2);
  assert.deepEqual(
    targets.map(({ url, background }) => ({ url, background })),
    [{ url: destination, background: true }],
  );
});

test("CDP failures distinguish unsupported contexts and unreachable sessions without endpoint details", async (t) => {
  for (const [reason, expected] of [
    [unsupported, "Browser context management is unsupported"],
    ["ECONNREFUSED", "Could not connect to the running browser"],
  ]) {
    const connect = t.mock.method(chromium, "connectOverCDP", async () => {
      throw new Error(`${reason} ${wsEndpoint}`);
    });
    await assert.rejects(
      attachRegistryBrowser({ wsEndpoint, destination }),
      (error) => {
        assert.equal(error.message, expected);
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(error.stack, /private-id|localhost|1234/);
        return true;
      },
    );
    connect.mock.restore();
  }
});
