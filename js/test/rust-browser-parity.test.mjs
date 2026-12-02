import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { FOCUS_PASSWORD, PAGE_STATE } from "../src/native-browser.mjs";
import { signInStrategyScript } from "../src/sign-in-strategy.mjs";

const source = (name) =>
  readFile(new URL(`../../rust/src/${name}`, import.meta.url), "utf8");

test("Rust and JavaScript share npm page predicates, expiry detection and browser focus", async () => {
  assert.equal((await source("npm-native-state.js")).trim(), PAGE_STATE.trim());
  assert.equal(
    (await source("focus-sign-in-dom.js")).trim(),
    FOCUS_PASSWORD.trim(),
  );
});

test("Rust and JavaScript use identical passkey and GitHub sign-in predicates", async () => {
  const script = (await source("sign-in-strategy-dom.js")).trim();
  for (const allowGithub of [true, false]) {
    assert.equal(
      script.replace("__PRM_GITHUB__", String(allowGithub)),
      signInStrategyScript({ github: allowGithub }).trim(),
    );
  }
});
