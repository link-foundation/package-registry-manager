import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import path from "node:path";

const execute = promisify(execFile);

// Constrain discovery to this checkout. Never relay Git's stderr or raw URLs.
export async function gitOrigin(root) {
  const git = async (...args) =>
    (
      await execute("git", args, {
        cwd: root,
        env: { ...process.env, GIT_DIR: ".git" },
      })
    ).stdout.trim();
  if (!(await stat(path.join(root, ".git")).catch(() => null))) {
    return {};
  }
  let names;
  try {
    names = (await git("remote")).split("\n").filter(Boolean);
  } catch {
    // File-only snapshots from organization scans have no Git object database.
    const url = await git(
      "config",
      "--file",
      ".git/config",
      "--get-all",
      "remote.origin.url",
    ).catch(() => "");
    return selectOrigin(url);
  }
  const remote = names.includes("origin")
    ? "origin"
    : names.length === 1
      ? names[0]
      : null;
  if (!remote) {
    return {
      warning: names.length
        ? "Ambiguous Git remotes. Configure origin."
        : "No Git remote configured.",
    };
  }
  return selectOrigin(
    await git("remote", "get-url", "--all", "--", remote).catch(() => ""),
  );
}
function selectOrigin(value) {
  const urls = [...new Set(value.split(/\r?\n/).filter(Boolean))];
  if (urls.length !== 1) {
    return {
      warning: urls.length
        ? "Ambiguous Git remote URLs. Configure one origin."
        : "No Git remote configured.",
    };
  }
  return { url: urls[0] };
}
