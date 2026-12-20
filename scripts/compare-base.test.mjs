import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";

test("compare all unvalidated commits and fall back to a full scan", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "prm-base-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  function commit(message) {
    git("-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "--allow-empty", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  const first = commit("initial");
  const green = commit("validated");
  const red = commit("failed");
  const head = commit("docs only");
  writeFileSync(join(cwd, "gh"), '#!/bin/sh\n[ "$2" = "--paginate" ] && [ -n "$RUNS" ] || exit 1\necho "$RUNS"\n', { mode: 0o755 });
  const output = join(cwd, "output");
  function base(event, runs = "") {
    writeFileSync(output, "");
    execFileSync("bash", [resolve("scripts/compare-base.sh")], {
      cwd, env: { ...process.env, PATH: cwd + delimiter + process.env.PATH,
        GITHUB_EVENT_NAME: event, GITHUB_REPOSITORY: "test/repo",
        GITHUB_OUTPUT: output, RUNS: runs },
    });
    return readFileSync(output, "utf8").trim();
  }
  assert.equal(base("push", [head, first, green].join("\n")), "compare-base=" + green);
  assert.equal(base("pull_request"), "compare-base=" + red);
  assert.equal(base("push"), "compare-base=");
});
