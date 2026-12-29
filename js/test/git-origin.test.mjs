import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inspectRepository } from "../src/discovery.mjs";

test("Git directories, worktrees and submodules use only the unambiguous origin", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "prm-origin-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, stdio: "pipe" });
  git(root, "init", "-q");
  await writeFile(
    path.join(root, "package.json"),
    '{"name":"library","version":"1.0.0"}',
  );
  git(root, "add", "package.json");
  git(
    root,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  assert.equal((await inspectRepository(root)).repository.github_owner, null);
  git(root, "remote", "add", "upstream", "git@github.com:fork/library.git");
  const remote = new URL("https://github.com/acme/library.git");
  remote.username = "user";
  remote.password = "private-value";
  git(root, "remote", "add", "origin", remote.href);
  git(root, "worktree", "add", "--detach", "linked", "HEAD");
  git(
    root,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    root,
    "sub",
  );
  git(
    path.join(root, "sub"),
    "remote",
    "set-url",
    "origin",
    "git@github.com:acme/library.git",
  );
  for (const dir of ["linked", "sub", "."]) {
    const result = await inspectRepository(path.join(root, dir));
    assert.equal(result.repository.github_owner, "acme");
    assert.equal(result.repository.github_repository, "library");
    assert.doesNotMatch(JSON.stringify(result), /private-value/);
  }
  git(
    root,
    "remote",
    "set-url",
    "--add",
    "origin",
    "https://github.com/other/library",
  );
  assert.equal((await inspectRepository(root)).repository.github_owner, null);
});
