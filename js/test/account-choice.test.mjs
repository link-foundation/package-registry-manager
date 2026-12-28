import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const state = mkdtempSync(join(tmpdir(), "prm-choices-"));
process.env.PRM_STATE_DIR = state;
test.after(() => rmSync(state, { recursive: true, force: true }));
test(
  "CLI pauses before mutations and resumes only the selected GitHub actor",
  { skip: process.platform === "win32" },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), "prm-account-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
case "$1 $2" in
"auth status") cat "$HOME/status";;
"auth token") echo "$6" >> "$HOME/used"; echo "$6";;
"api user") echo "$GH_TOKEN";;
*) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    const accounts = ["alice", "bob"];
    const run = (ref = "", pkg = "test") => {
      writeFileSync(
        join(home, "status"),
        JSON.stringify({
          hosts: {
            "github.com": accounts.map((login) => ({
              login,
              state: "success",
            })),
          },
        }),
      );
      return spawnSync(
        process.env.PRM_TEST_BINARY ?? process.execPath,
        [
          ...(process.env.PRM_TEST_BINARY
            ? []
            : [fileURLToPath(new URL("../src/cli.mjs", import.meta.url))]),
          "setup",
          "--execute",
          "--yes",
          "--registry",
          "nuget",
          "--package",
          pkg,
          "--repository",
          home,
          "--format",
          "json",
        ],
        {
          cwd: home,
          encoding: "utf8",
          env: {
            HOME: home,
            PATH: home + delimiter + process.env.PATH,
            PRM_GITHUB_CHOICE: ref,
          },
        },
      );
    };
    const first = run();
    assert.equal(first.status, 4, first.stderr);
    const result = JSON.parse(first.stdout);
    assert.equal(result.choices.length, 2);
    assert.doesNotMatch(first.stdout, /alice|bob/);
    const ref = result.choices[1].reference;
    accounts.reverse();
    assert.equal(run(ref, "changed").status, 4);
    assert.equal(existsSync(join(home, "used")), false);
    const resumed = run(ref);
    assert.notEqual(resumed.status, 4, resumed.stderr);
    assert.equal(readFileSync(join(home, "used"), "utf8"), "bob\n");
  },
);

test("different credentials for one identity require a scoped, expiring choice", async (t) => {
  const { selectAccount } = await import("../src/account-choice.mjs");
  const home = mkdtempSync(join(tmpdir(), "prm-account-"));
  const original = process.env;
  process.env = {
    ...original,
    HOME: home,
    USERPROFILE: home,
    PRM_SIGN_IN_CHOICE: "",
  };
  t.after(() => {
    process.env = original;
    rmSync(home, { force: true, recursive: true });
  });
  const first = {
    browser: "chrome",
    profile: "default",
    login: "alice",
    credential: "private-id",
    method: "passkey",
    provider: "native",
  };
  const second = { ...first, credential: "another-id" };
  const choose = (items, registry = "nuget") =>
    selectAccount(items, registry, "profile", ["setup"]);
  assert.equal(choose([first, first]), first);
  assert.throws(
    () => choose([first, second]),
    (error) => {
      const { choices } = error.selection;
      assert.equal(choices.length, 2);
      assert.doesNotMatch(
        JSON.stringify(choices),
        /alice|private-id|another-id/,
      );
      process.env.PRM_SIGN_IN_CHOICE = choices[1].reference;
      return true;
    },
  );
  assert.equal(choose([second, first]), second);
  assert.throws(() => choose([first]), /selection_required/);
  assert.throws(() => choose([second, first], "npm"), /selection_required/);
  process.env.PRM_SELECTED_GITHUB_ACTOR = "different";
  assert.throws(() => choose([second, first]), /selection_required/);
  delete process.env.PRM_SELECTED_GITHUB_ACTOR;
  t.mock.method(Date, "now", () => Number.MAX_SAFE_INTEGER);
  assert.throws(() => choose([second, first]), /selection_required/);
});
