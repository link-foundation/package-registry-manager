import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { CHALLENGE_SNIPPET } from "../src/challenge.mjs";
import { FOCUS_PASSWORD, PAGE_STATE } from "../src/native-browser.mjs";
import { signInStrategyScript } from "../src/sign-in-strategy.mjs";

const source = async (name) =>
  (await readFile(new URL(`../../rust/src/${name}`, import.meta.url), "utf8"))
    .replaceAll("\r\n", "\n")
    .trim();

test("Rust and JavaScript share npm page predicates, expiry detection and browser focus", async () => {
  assert.ok(
    (await source("approvals/browser.rs")).includes(CHALLENGE_SNIPPET.trim()),
  );
  assert.equal(await source("npm-native-state.js"), PAGE_STATE.trim());
  assert.equal(await source("focus-sign-in-dom.js"), FOCUS_PASSWORD.trim());
});

test("Rust and JavaScript use identical passkey and GitHub sign-in predicates", async () => {
  const script = await source("sign-in-strategy-dom.js");
  for (const allowGithub of [true, false]) {
    assert.equal(
      script
        .replaceAll("__PRM_GITHUB__", String(allowGithub))
        .replaceAll("__PRM_MICROSOFT__", "false"),
      signInStrategyScript({ github: allowGithub }).trim(),
    );
  }
});

test("registry provider matrix is shared", async () => {
  assert.deepEqual(
    JSON.parse(await source("sign-in-capabilities.json")),
    (
      await import("../src/sign-in-capabilities.json", {
        with: { type: "json" },
      })
    ).default,
  );
});
